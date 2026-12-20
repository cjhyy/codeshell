// Scenarios of the old automation/hydrateOrder.steer.test.ts (aligning a
// cached or live steer with the disk history by steerId / clientMessageId)
// moved to the v3 read path, where a steer is one Host userMessage item in its
// turn. Mapping: docs/todo/session-v2-step6-test-migration/hydrateOrder.steer.test.md
import { expect, test } from "bun:test";
import {
  delta,
  done,
  project,
  user,
  type Frame,
} from "../../../../../scripts/session-items-fixture";
import { content, mount, props, turnOf } from "../../../test-utils/v3Host.fixture";

const steer = (text: string, clientMessageId?: string): Frame => ({
  type: "steer_injected",
  text,
  ...(clientMessageId ? { clientMessageId } : {}),
});
const users = (f: Awaited<ReturnType<typeof mount>>) =>
  f.find("data-item-type", "userMessage").map((n) => content(n));
const itemsOf = (frames: Frame[]) => project(frames).open.turns.flatMap((t) => t.items ?? []);

for (const historyFirst of [false, true])
  test(`a steer shows once whether history or live delivery comes first (history first: ${historyFirst})`, async () => {
    const answered: Frame[] = [
      user("start", "client"),
      { type: "stream_request_start", turnNumber: 1 },
      steer("same request", "steer-client"),
      delta("answer"),
      done("answer"),
    ];
    const f = await mount({ s: historyFirst ? answered : answered.slice(0, 2) });
    if (!historyFirst) await f.act(() => f.append("s", answered.slice(2)));
    const steerItem = itemsOf(answered).find((i) => i.type === "userMessage" && i.steer)!;
    for (let repeat = 0; repeat < 3; repeat++) {
      // The same item delivered again, and a reconcile after switching away and back.
      await f.act(() => f.send("s", "session-v2/item/updated", { item: steerItem }));
      await f.select("s");
      expect(f.times("same request")).toBe(1);
      expect(f.times("answer")).toBe(1);
      expect(users(f)).toHaveLength(2);
    }
  });

test("a steer followed by a streaming reply continues that reply once", async () => {
  const frames: Frame[] = [
    user("start", "client"),
    { type: "stream_request_start", turnNumber: 1 },
    steer("same request"),
    delta("partial"),
  ];
  const f = await mount({ s: frames });
  const reply = itemsOf(frames).find((i) => i.type === "agentMessage")!;
  await f.act(() =>
    f.send("s", "session-v2/item/agentMessage/delta", {
      turnId: reply.turnId,
      itemId: reply.itemId,
      offset: "partial".length,
      delta: " continues",
    }),
  );
  await f.act(() => new Promise((r) => setTimeout(r, 300)));
  expect(f.times("partial continues")).toBe(1);
  expect(f.times("same request")).toBe(1);
});

test("the same steer text in two separate turns stays two messages", async () => {
  const f = await mount({
    s: [
      ...turnOf(
        [user("first", "a"), steer("same request", "old-steer"), delta("answer"), done("answer")],
        "a",
      ),
      ...turnOf(
        [user("second", "b"), steer("same request", "new-steer"), delta("answer"), done("answer")],
        "b",
      ),
    ],
  });
  for (const id of ["a", "b"])
    expect(content(f.find("data-turn-id", id)[0])).toContain("same request");
  expect(f.times("same request")).toBe(2);
});

test("a running turn keeps streaming into its own reply beside an older same-text turn", async () => {
  const live: Frame[] = turnOf(
    [
      user("same request", "live-client"),
      { type: "stream_request_start", turnNumber: 1 },
      delta("partial"),
    ],
    "live-run",
  );
  const frames: Frame[] = [
    ...turnOf([user("same request", "other-client"), delta("answer"), done("answer")], "old-run"),
    ...live,
  ];
  const f = await mount({ s: frames });
  await f.act(() => f.append("s", [{ ...delta(" continues"), runId: "live-run" }]));
  await f.act(() => new Promise((r) => setTimeout(r, 300)));
  expect(content(f.find("data-turn-id", "old-run")[0])).toContain("answer");
  expect(content(f.find("data-turn-id", "old-run")[0])).not.toContain("continues");
  expect(content(f.find("data-turn-id", "live-run")[0])).toContain("partial continues");
  expect(props(f.find("data-turn-id", "live-run")[0])["data-turn-status"]).toBe("inProgress");
});
