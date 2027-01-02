// Cases removed from contextSelection.test.ts: the handoff summary
// (`handoffSummaryFromTurn` over renderer messages) moved to its v3
// replacement `readSummary`, which reads the Host's turns and items through
// the shared SessionClient; the external handoff (`buildExternalRuntimeHandoff`)
// moved to `buildItemHandoff` over Host items. Mapping:
// docs/todo/session-v2-step6-test-migration/contextSelection.test.md
import { expect, test } from "bun:test";
import {
  delta,
  done,
  fixture,
  project,
  tool,
  user,
  type Frame,
} from "../../../../../scripts/session-items-fixture";
import { readSummary } from "../../../app/workbenchInput";
import { buildItemHandoff } from "../../../../shared/session-handoff";
import { turnOf } from "../../../test-utils/v3Host.fixture";

const asked: Frame[] = [
  ...turnOf([user("ask", "earlier"), delta("older answer"), done("older answer")], "earlier"),
  ...turnOf([user("ask", "handoff"), { type: "stream_request_start", turnNumber: 1 }], "handoff"),
];
async function summary(frames: Frame[], id = "handoff") {
  const f = await fixture(frames);
  try {
    return await readSummary(f.client as never, f.client.hello, "p", "s", id);
  } finally {
    f.client.dispose();
  }
}

test("the last finished reply of the asked turn is the summary; a later turn is not part of it", async () => {
  const handoff = turnOf(
    [
      delta("let me look"),
      tool("t", "fileRead", { path: "a" }),
      delta(" the summary "),
      done(" the summary "),
    ],
    "handoff",
  );
  const later = turnOf([user("next", "next"), delta("unrelated"), done("unrelated")], "next");
  expect(await summary([...asked, ...handoff, ...later])).toEqual({
    status: "ready",
    summary: "the summary",
  });
});

test("a stopped turn has no summary", async () => {
  const stopped = turnOf([delta("partial"), done("", { reason: "aborted_streaming" })], "handoff");
  expect(await summary([...asked, ...stopped])).toEqual({ status: "failed" });
});

test("DIFFERS: an unknown request or a turn still writing reads as failed, not pending", async () => {
  // Old handoffSummaryFromTurn: both were { status: "pending" } (App then showed "summary missing").
  // readSummary: no completed turn for the id → failed (App stops quietly; the stream explains it).
  expect(await summary(asked, "unknown")).toEqual({ status: "failed" });
  expect(await summary(asked)).toEqual({ status: "failed" });
  const writing = turnOf([delta("still writing")], "handoff");
  expect(await summary([...asked, ...writing])).toEqual({ status: "failed" });
});

test("a completed asked turn without a reply is pending", async () => {
  const silent = turnOf([done("")], "handoff");
  expect(await summary([...asked, ...silent])).toEqual({ status: "pending" });
});

test("the input being sent is left out of its handoff; same-text history and notices stay", async () => {
  const items = project([
    ...turnOf([user("repeat", "prior"), { type: "error", error: "required context" }], "prior"),
    ...turnOf([user("repeat", "current")], "current"),
  ]).open.turns.flatMap((t) => t.items ?? []);
  // The Host never repeats an item id; a replay of the current input is the same item.
  expect(
    buildItemHandoff(
      items.filter((i) => i.clientMessageId === "current"),
      "current",
    ),
  ).toBeUndefined();
  const handoff = buildItemHandoff([...items, ...items.slice(-1)], "current")!;
  expect(handoff.split("USER: repeat")).toHaveLength(2);
  expect(handoff).toContain("required context");
});
