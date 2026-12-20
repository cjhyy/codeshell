import { expect, test } from "bun:test";
import {
  createFoldState,
  foldEvent,
  createFoldSnapshot,
  applyFoldOps,
  parseFoldState,
  serializeFoldState,
  type FoldEvent,
} from "./index.js";
import { foldStateLimits } from "./limits.js";

const toolName = "browser_act";
const end = (kind: string, id: string, status = "completed") => ({
  type: "background_agent_completed",
  agentId: "browser-" + kind + "-" + id,
  browserWork: { kind, id },
  status,
  description: "irrelevant",
  enqueuedAt: 1,
});
const result = (id: string, state = "running", hand = "waiting", extra: object = {}) => ({
  type: "tool_result",
  result: {
    id,
    toolName,
    uiVisibility: "full",
    browser: {
      operation: "click",
      milestone: true,
      takeover: { id: "same", reason: "other", state: hand },
      downloads: [
        { id: "same", state },
        { id: "separate", state: "pending" },
      ],
    },
    ...extra,
  },
});
function project(frames: object[], restore: boolean) {
  let state = createFoldState("local");
  const snapshot = createFoldSnapshot();
  for (const [i, event] of frames.entries()) {
    const ops = foldEvent(state, {
      event: { runId: "turn", ...event } as FoldEvent,
      ordinal: i + 1,
    });
    applyFoldOps(snapshot, ops);
    if (restore) state = parseFoldState(serializeFoldState(state), "local");
  }
  return { rows: snapshot.items.turn as Record<string, any>, state };
}
for (const restore of [false, true]) {
  test(
    "early, late and conflicting terminal facts stay isolated by kind and id, checkpoint=" +
      restore,
    () => {
      const frames = [
        end("download", "same", "failed"),
        result("a"),
        end("download", "same"),
        result("b", "completed", "returned"),
        end("handoff", "same", "cancelled"),
        result("c"),
        end("download", "separate", "cancelled"),
      ];
      const { rows, state } = project(frames, restore);
      for (const key of ["a", "b", "c"])
        expect(rows[key].browser).toMatchObject({
          takeover: { state: "returned" },
          downloads: [
            { id: "same", state: "failed" },
            { id: "separate", state: "cancelled" },
          ],
        });
      expect(state.browserOwners).toEqual([]);
      expect(state.browserSettlements).toHaveLength(3);
      expect(() => parseFoldState(serializeFoldState(state), "different")).toThrow();
      expect(project([result("a")], restore).rows.a.browser.downloads[0].state).toBe("running");
    },
  );
  test(
    "invalid and non-native completions and suppressed results cannot settle a public receipt, checkpoint=" +
      restore,
    () => {
      const source = { itemSource: { channel: "externalRuntime" } };
      const { rows, state } = project(
        [
          { ...end("download", "same"), ...source },
          { ...end("download", "same"), agentId: "browser-handoff-same" },
          end("invalid", "same"),
          end("download", "invalid/id"),
          end("handoff", "same", "waiting"),
          result("hidden", "completed", "returned", { uiVisibility: "hidden" }),
          result("held", "completed", "returned", { withheld: true }),
          result("private", "completed", "returned", { sensitive: true }),
          { ...result("ext", "completed", "returned"), ...source },
          {
            type: "tool_use_start",
            toolCall: {
              id: "gone",
              toolName,
              args: {},
              uiVisibility: "full",
              browser: { operation: "click", milestone: false },
            },
          },
          { type: "tombstone", messageId: "gone" },
          result("gone", "completed", "returned"),
          result("public"),
        ],
        restore,
      );
      expect(rows.gone).toBeUndefined();
      expect(rows.hidden).toBeUndefined();
      for (const id of ["private", "held", "ext"]) expect(rows[id].browser).toBeUndefined();
      expect(rows.public.browser.takeover.state).toBe("waiting");
      expect(rows.public.browser.downloads[0].state).toBe("running");
      expect(state.browserSettlements).toBeUndefined();
    },
  );
}
test("terminal identities use a bounded checkpoint, never record payloads or duplicate rows", () => {
  const many = Array.from({ length: foldStateLimits.settledWork + 7 }, (_, i) =>
    end("download", "sample" + i),
  );
  const { state, rows } = project([...many, ...many.slice(-3)], true);
  expect(rows).toBeUndefined();
  expect(state.browserSettlements).toHaveLength(foldStateLimits.settledWork);
  expect(state.browserSettlements?.[0]).toEqual({
    kind: "download",
    id: "sample7",
    status: "completed",
  });
  expect(serializeFoldState(state)).not.toContain("irrelevant");
});

test("handoff content and summaries stay private, ordinary summaries survive and replaced owners stay detached", () => {
  const summary = (id: string) => ({
    type: "tool_summary",
    toolCallIds: [id],
    summary: "sample summary",
  });
  const frame = result("hand", "running", "waiting", {
    result: "private observation",
    error: "private receipt",
  });
  const ordinary = {
    type: "tool_result",
    result: { id: "plain", toolName: "Read", result: "text" },
  };
  const { rows } = project([frame, summary("hand"), ordinary, summary("plain")], true);
  for (const key of ["summary", "result", "error"]) expect(rows.hand[key]).toBeUndefined();
  expect(rows.plain.summary).toBe("sample summary");
  const replacement = {
    type: "background_work_started",
    workId: "replacement",
    toolCallId: "hand",
    workKind: "shell",
    background: true,
  };
  const newer = project(
    [frame, replacement, end("handoff", "same"), end("download", "same"), result("next")],
    true,
  );
  expect(newer.rows.hand.browser).toBeUndefined();
  expect(newer.rows.next.browser.takeover.state).toBe("returned");
  expect(newer.rows.next.browser.downloads[0].state).toBe("completed");
});
