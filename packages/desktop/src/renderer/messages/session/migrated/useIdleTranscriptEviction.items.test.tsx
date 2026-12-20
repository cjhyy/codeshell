// Scenarios of the old app/useIdleTranscriptEviction.test.tsx (releasing idle
// renderer buckets after their snapshot was durably written) moved to the v3
// read path: the shared SessionClient keeps a bounded set of Session views and
// reopens an evicted one from the Host. Mapping:
// docs/todo/session-v2-step6-test-migration/useIdleTranscriptEviction.test.md
import { expect, test } from "bun:test";
import { delta, user, type Frame } from "../../../../../scripts/session-items-fixture";
import { exchange, mount, turnOf } from "../../../test-utils/v3Host.fixture";

const sessions: Record<string, Frame[]> = {};
for (let i = 0; i < 13; i++) sessions[`s${i}`] = exchange(`r${i}`, `question ${i}`, `answer ${i}`);

test("after visiting many Sessions, an early one comes back complete from the Host", async () => {
  const f = await mount(sessions, undefined, "s0");
  for (let i = 1; i < 13; i++) {
    await f.select(`s${i}`);
    expect(f.text()).toContain(`answer ${i}`);
  }
  await f.select("s0");
  expect(f.times("question 0")).toBe(1);
  expect(f.times("answer 0")).toBe(1);
  expect(f.text()).not.toContain("answer 12");
  // Old: ten idle buckets plus the active one stayed in memory after a durable write.
  // Observed: the client's bounded cache dropped s0, so returning reads it again.
  expect(f.count("session-v2/sessions/open", "s0")).toBe(2);
  // The most recent Session is still cached and reconciles without a new open.
  await f.select("s12");
  expect(f.count("session-v2/sessions/open", "s12")).toBe(1);
});

test("a Session that was running when left shows output published while away on return", async () => {
  const running: Frame[] = turnOf([user("long task", "busy"), delta("started")], "busy");
  const f = await mount({ ...sessions, busy: running }, undefined, "busy");
  await f.select("s1");
  f.streams.busy!.frames = [...running, { ...delta(" and finished"), runId: "busy" }];
  await f.select("busy");
  await f.act(() => new Promise((r) => setTimeout(r, 300)));
  expect(f.times("started and finished")).toBe(1);
  expect(f.text()).not.toContain("answer 1");
});
