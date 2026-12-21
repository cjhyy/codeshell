// Scenarios of the old transcriptHydration.test.ts and
// transcriptHydration.prefix.test.ts (replaying a cached prefix, the main
// process snapshot and canonical disk history into one renderer bucket) moved
// to the v3 read path: the first page comes from `sessions/open`, the rest
// from Host notifications, all folded by the Host. Mappings:
// docs/todo/session-v2-step6-test-migration/transcriptHydration.test.md and
// transcriptHydration.prefix.test.md
import { expect, test } from "bun:test";
import { delta, done, user, type Frame } from "../../../../../scripts/session-items-fixture";
import { content, mount, props, turnOf } from "../../../test-utils/v3Host.fixture";

const id = { runId: "run", clientMessageId: "first-client" };
const events: Frame[] = [
  { type: "session_started", sessionId: "s" },
  { type: "stream_request_start", turnNumber: 1, messageId: "first-reply" },
  {
    type: "tool_use_start",
    toolCall: {
      id: "call",
      toolName: "Write",
      presentation: "toolCall",
      args: { file_path: "/work/note.txt" },
    },
  },
  { type: "tool_result", result: { id: "call", toolName: "Write", result: "written" } },
  { type: "steer_injected", text: "continue", clientMessageId: "second-client" },
  { type: "stream_request_start", turnNumber: 2, messageId: "second-reply" },
  delta("final "),
  delta("reply"),
  {
    type: "assistant_message",
    messageId: "second-reply",
    message: { role: "assistant", content: "final reply" },
  },
  done("final reply"),
].map((frame) =>
  // The Engine tags a steer with its own input id (see the real-Engine steer case in
  // useTranscriptBuckets.items.test.tsx); every other frame carries the run's identity.
  frame.type === "steer_injected" ? { ...frame, runId: "run" } : { ...frame, ...id },
);
const first = { ...user("continue", "first-client"), runId: "run" };

for (let cut = 0; cut <= events.length; cut++)
  test(`a window opened after ${cut} journal frames ends with the same turn once the rest arrives`, async () => {
    const f = await mount({ s: [first, ...events.slice(0, cut)] });
    if (cut < events.length) await f.act(() => f.append("s", events.slice(cut)));
    await f.act(() => new Promise((r) => setTimeout(r, 300)));
    // The completed turn folds its process; open it to see the tool and the steer.
    await f.click("data-process");
    const users = f.find("data-item-type", "userMessage");
    expect(users.map((n) => content(n).includes("continue"))).toEqual([true, true]);
    expect(f.find("data-item-id", "call")).toHaveLength(1);
    expect(f.times("final reply")).toBe(1);
    expect(f.find("data-turn-id")).toHaveLength(1);
    expect(props(f.find("data-turn-id", "run")[0])["data-turn-status"]).toBe("completed");
  });

test("a buffered new request with the same reply text is a distinct later turn", async () => {
  const f = await mount({ s: [first, ...events] });
  await f.act(() =>
    f.append(
      "s",
      turnOf(
        [
          user("continue", "third-client"),
          { type: "stream_request_start", turnNumber: 1 },
          delta("final reply"),
        ],
        "third",
      ),
    ),
  );
  await f.act(() => new Promise((r) => setTimeout(r, 300)));
  expect(f.find("data-turn-id").map((n) => props(n)["data-turn-id"])).toEqual(["run", "third"]);
  expect(f.times("final reply")).toBe(2);
  expect(f.find("data-message-state", "streaming")).toHaveLength(1);
});

test("Stops in two turns with the same text stay two stop rows; repeated delivery adds none", async () => {
  const stopped = (runId: string, ms: number) =>
    turnOf(
      [
        user("Stop", runId),
        delta("Partial"),
        done("", { reason: "aborted_streaming", durationMs: ms }),
      ],
      runId,
    );
  const f = await mount({ s: [...stopped("old", 1_000), ...stopped("next", 456_000)] });
  await f.select("s");
  const rows = f.find("data-terminal", "interrupted");
  expect(rows).toHaveLength(2);
  for (const runId of ["old", "next"]) {
    const turn = content(f.find("data-turn-id", runId)[0]);
    expect(turn.indexOf("Partial")).toBeLessThan(turn.indexOf("已停止"));
  }
});

test("Stops of two turns that reuse one client id stay two stop rows", async () => {
  const stopped = (runId: string) =>
    turnOf(
      [user(runId, "ambiguous"), delta("Partial"), done("", { reason: "aborted_streaming" })],
      runId,
    );
  const f = await mount({ s: [...stopped("first"), ...stopped("second")] });
  expect(f.find("data-turn-id")).toHaveLength(2);
  expect(f.find("data-terminal", "interrupted")).toHaveLength(2);
});

const steerTurn = (clientMessageId: string): Frame[] =>
  turnOf(
    [
      user("two", "two"),
      { type: "stream_request_start", turnNumber: 1 },
      { type: "steer_injected", text: "actual injection", clientMessageId },
      delta("b"),
    ],
    "two",
  );

test("a steer reusing an earlier turn's input id stays its own message in its own turn", async () => {
  const f = await mount({
    s: [
      ...turnOf([user("unrelated", "conflict"), delta("a"), done("a")], "one"),
      ...steerTurn("conflict"),
    ],
  });
  expect(content(f.find("data-turn-id", "two")[0])).toContain("actual injection");
  expect(content(f.find("data-turn-id", "one")[0])).not.toContain("actual injection");
  expect(f.times("unrelated")).toBe(1);
});

test("DIFFERS: a steer stamped with its own turn's input id is folded as an echo of that input", async () => {
  // Old prefix test stamped every stream event (the steer too) with the run's
  // clientMessageId and still showed the steer as a second user row. On v3 the
  // fold treats an equal clientMessageId in the same turn as the same input, so
  // the steer text is not shown. The real Engine tags a steer with its own id.
  const f = await mount({ s: steerTurn("two") });
  expect(f.find("data-item-type", "userMessage")).toHaveLength(1);
  expect(f.text()).not.toContain("actual injection");
});
