/**
 * Public §9.1 entry point, independent of bun:test. Each key is also the
 * scenario test name. Iterate sample.frames for the exact inputs, including
 * repeats and supplements. Pass the matrix's recordedCases() to share runs.
 */
import { recordedCases, type ReplayCase, type ReplayFrame } from "./replay-cases.js";
import { adapt, recordings, scenario, sequence, supplement } from "./scenario-source.js";
import { workScenarios } from "./scenario-work.js";

export const roomOutput = "a".repeat(65535) + "🌱end";
const room = (frame: ReplayFrame) =>
  adapt(frame, "§13.6 route the CLI event through the room agent", {
    itemSource: { channel: "roomAgent" },
  });
type Sources = ReturnType<typeof recordings>;

function takeover({ clip }: Sources, claude: boolean) {
  const scene = claude ? "question" : "input";
  const channel = (name: "roomAgent" | "fileTracker") =>
    clip(scene, 4, claude ? 9 : 5).map((frame) => {
      const reply = frame.event.type === "text_delta" || frame.event.type === "assistant_message";
      const identity = claude
        ? { itemId: "message-uuid", blockIndex: 2 }
        : { itemId: "codex-item" };
      return adapt(frame, `§13.6 missing CLI identity on ${name}, replay the same source frames`, {
        itemSource: { channel: name, ...(reply ? identity : {}) },
      });
    });
  const sample = sequence(
    claude ? "takeover-claude" : "takeover-codex",
    clip(scene, 1, 3),
    channel("fileTracker"),
    channel("roomAgent"),
    clip(scene, claude ? 10 : 6),
  );
  return scenario(
    sample,
    claude ? 9 : 5,
    "Stop tracking, replay the completed CLI message on the room channel",
  );
}

function rooms(src: Sources) {
  const { clip, one } = src;
  const start = room(one("large-result", 5));
  const result = room(one("large-result", 6));
  const long = sequence(
    "room-long",
    clip("large-result", 1, 3),
    start,
    adapt(
      result,
      "Restore a public UTF-8 result across the 64 KiB limit after capture shortened it",
      {
        "result.result": roomOutput,
      },
    ),
    one("large-result", 16),
  );
  const hidden = sequence(
    "room-withheld",
    clip("large-result", 1, 3),
    start,
    adapt(result, "§13.6 public shape after removing a withheld body at ingress", {
      "result.result": undefined,
      "result.withheld": true,
    }),
    one("large-result", 16),
  );
  const diff = sequence(
    "room-diff",
    clip("large-result", 1, 3),
    ...clip("turn-diff", 23, 24).map(room),
    adapt(
      room(one("turn-diff", 25)),
      "§13.6 add a second, distinguishable file to the recorded one-file snapshot",
      {
        "files.1": {
          path: "sample/second.ts",
          status: "added",
          diff: "+second",
          added: 1,
          removed: 0,
        },
        "trackedPaths.1": "sample/second.ts",
      },
    ),
    room(one("turn-diff", 26)),
    one("large-result", 16),
  );
  return {
    "room-long": scenario(long, 4, "Receive the fragmented long result"),
    "room-diff": scenario(diff, 5, "Publish a multi-file turn snapshot"),
    "room-withheld": scenario(
      hidden,
      4,
      "Inject a synthetic private payload at ingress before filtering",
    ),
    "takeover-codex": takeover(src, false),
    "takeover-claude": takeover(src, true),
  };
}

/** Same sequence for all cuts and for a single physical run. A 6 MiB
 * result takes just over half a segment after framing and base64. The
 * first copy fills the anchor, the second starts segment 1. Sixteen more
 * force its removal. Reuse one immutable body and never check it in. */
export function rotationScenario(physical = false, src = recordings(recordedCases())) {
  const { clip, one } = src;
  const padding = adapt(
    one("large-result", 6),
    "§4.2 replay a settled result for bounded segment pressure (18 copies, one shared body)",
    { "result.result": "P".repeat(physical ? 6 * 1024 * 1024 : 64) },
  );
  const sample = sequence(
    "rotation",
    clip("large-result", 1, 5),
    padding,
    one("large-result", 7),
    Array<ReplayFrame>(17).fill(padding),
    clip("large-result", 8, 16),
  );
  return scenario(
    sample,
    8,
    "Archive through the first segment, force retention expiry, delete and rebuild",
  );
}

export function replayScenarios(recorded: ReplayCase[] = recordedCases()) {
  const src = recordings(recorded);
  const { whole, clip, one } = src;
  const asked = () => [
    ...clip("async-call", 1, 5),
    adapt(one("async-call", 6), "§13.4 captured call has no structured request outcome", {
      "result.question": { status: "asked", requestId: "request" },
    }),
    ...clip("async-call", 7, 13),
  ];
  const answer = sequence(
    "async-answer",
    asked(),
    adapt(
      one("agent-cross-turn", 9),
      "§13.4 supply a linked answer independent of the display text",
      {
        clientMessageId: "ask-user-request",
        asyncAnswer: { requestId: "request", answer: "Option B" },
      },
    ),
    adapt(one("agent-cross-turn", 10), "Keep the second run's client id consistent", {
      clientMessageId: "ask-user-request",
    }),
    one("agent-cross-turn", 12),
  );
  const close = sequence(
    "async-close",
    asked(),
    supplement("§13.4 Host closes an unanswered request", {
      type: "question_closed",
      requestId: "request",
      outcome: "session_closed",
    }),
  );
  const approval = sequence(
    "approval-restart",
    one("shell-launch", 1),
    clip("shell-launch", 6, 8),
    supplement("§13.4 Host asks for a manual decision before Bash", {
      type: "approval_requested",
      runId: "id2",
      requestId: "manual",
      toolName: "Bash",
      toolCallId: "id6",
      action: "echo sample",
      risk: "medium",
    }),
    supplement("§13.4 new Host expires a persisted request with no remaining waiter", {
      type: "approval_resolved",
      requestId: "manual",
      decision: "expired",
      decidedBy: { kind: "host" },
    }),
    one("shell-launch", 9),
    one("shell-receipt", 6),
  );
  const stream = sequence(
    "text-reconnect",
    clip("claude-code", 1, 4),
    ...clip("claude-code", 5, 7).map((frame, i) =>
      adapt(frame, "§5.3 and §13.6 restore a stable external block and distinct UTF-16 chunks", {
        itemSource: { channel: "externalRuntime", itemId: "stream-uuid", blockIndex: 1 },
        text: ["A🌱", "中", "Z"][i],
      }),
    ),
    one("claude-code", 8),
  );
  return {
    native: scenario(whole("native"), 3, "Settle the streamed assistant message"),
    codex: scenario(whole("codex"), 3, "End a Codex wake run"),
    "claude-code": scenario(whole("claude-code"), 2, "Replay the duplicate session start"),
    agent: scenario(whole("agent"), 18, "Run nested tools under a native agent"),
    question: scenario(whole("question"), 5, "Return the recorded synchronous tool result"),
    compact: scenario(whole("compact"), 2, "Record the compaction boundary"),
    retry: scenario(whole("retry"), 39, "Revoke the partial answer and retry the same message"),
    parallel: scenario(whole("parallel"), 7, "Finish the second command before the first"),
    "agent-cross-turn": scenario(
      whole("agent-cross-turn"),
      10,
      "Return the child result after the next parent turn opens",
    ),
    "async-answer": scenario(answer, 13, "Answer the waiting question in a new turn"),
    "async-close": scenario(close, 13, "Close without a reply"),
    "approval-restart": scenario(approval, 5, "Restart with a waiting approval and no live waiter"),
    "open-gap": scenario(
      whole("drive-background"),
      10,
      "End a turn without changing items before subscribe",
    ),
    rotation: rotationScenario(false, src),
    "input-retry": scenario(
      whole("input"),
      1,
      "Drop the durable receipt, close, reopen and retry the same submission",
    ),
    "text-reconnect": scenario(
      stream,
      5,
      "Disconnect, recover the missed chunk and deliver an overlapping delta",
    ),
    "changes-update": scenario(whole("parallel"), 6, "Update a still unread item after page one"),
    ...rooms(src),
    ...workScenarios(src),
  };
}
export type ScenarioId = keyof ReturnType<typeof replayScenarios>;
