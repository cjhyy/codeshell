import { afterEach, expect, test } from "bun:test";
import {
  HOST,
  cleanupHistoryFixtures,
  context,
  done,
  entry,
  home,
  reader,
  run,
  say,
  session,
  started,
  user,
} from "./session-history-pages.fixture.js";

// Synthetic placeholder data only.
afterEach(cleanupHistoryFixtures);

const asked = (requestId: string, runId?: string) => ({
  type: "approval_requested",
  requestId,
  toolName: "Claude Code Bash",
  action: "placeholder",
  risk: "medium",
  ...(runId && { runId }),
});
const waiter = (requestId: string, runId?: string) => ({
  requestId,
  kind: "approval" as const,
  runId,
  recorded: true,
  child: false,
});

/** A Session of `turns` finished turns, then `events`, opened with `waiters`. */
function open(turns: number, events: object[], waiters: object[]) {
  const h = home();
  const s = session(h, "late");
  for (let n = 0; n < turns; n++)
    s.write([started(run(n)), user(run(n), "u"), say(run(n), "a"), done(run(n))] as never);
  if (events.length) s.write(events as never);
  return reader(h).pages.open({ hostId: HOST, sessionId: s.id }, {
    ...context,
    session: { ...entry(s.id), pendingApprovals: waiters.length },
    waiters,
  } as never) as any;
}

test("an approval raised after its turn ended can be answered where the fold put it", () => {
  const inRun = open(1, [asked("r", run(0))], [waiter("r", run(0))]);
  expect(inRun.result.pending.approvals).toEqual([{ requestId: "r", turnId: run(0), itemId: "r" }]);

  // No run was named: the fold keeps it in the latest turn.
  const unnamed = open(2, [asked("r")], [waiter("r")]);
  expect(unnamed.status).toBe("ok");
  expect(unnamed.result.pending.approvals).toEqual([
    { requestId: "r", turnId: run(1), itemId: "r" },
  ]);
});

test("a launching turn that is already folded away does not hide its approval", () => {
  const late = open(70, [asked("r", run(0))], [waiter("r", run(0))]);
  expect(late.status).toBe("ok");
  expect(late.result.pending.approvals).toEqual([{ requestId: "r", turnId: run(69), itemId: "r" }]);
});

test("a request without a readable item is left out; the Session and other requests stay usable", () => {
  const mixed = open(1, [asked("good", run(0))], [waiter("lost", run(0)), waiter("good", run(0))]);
  expect(mixed.status).toBe("ok");
  expect(mixed.result.turns).toHaveLength(1);
  expect(mixed.result.session.pendingApprovals).toBe(2);
  expect(mixed.result.pending.approvals).toEqual([
    { requestId: "good", turnId: run(0), itemId: "good" },
  ]);
});
