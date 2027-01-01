import { expect, test } from "bun:test";
import { workScreen, workWritable, type WorkSelection } from "../src/work-session-state";

const selection = (phase: WorkSelection["phase"], session?: { phase: string }) =>
  ({ sessionId: "s1", phase, ...(session ? { session } : {}) }) as unknown as WorkSelection;

test("authorized cached turns are visible but read-only while binding and hidden on access loss", () => {
  const cached = { phase: "ready", visibleItems: [{ id: "a" }, { id: "b" }] };
  expect(workScreen(selection("loading", cached))).toEqual({ kind: "turns" });
  expect(workWritable(selection("loading", cached))).toBe(false);
  expect(workScreen(selection("denied", cached)).kind).toBe("notice");
  expect(workScreen(selection("disconnected", cached)).kind).toBe("notice");
});

// B-15: an unregistered Session never invites a first message, and a failed
// read of a registered one always offers a retry.
test("each read phase has its own screen; only a freshly created Session invites a first message", () => {
  expect(workScreen()).toEqual({ kind: "loading" });
  expect(workScreen(selection("loading"))).toEqual({ kind: "loading" });
  expect(workScreen(selection("ready"))).toEqual({ kind: "loading" });
  expect(workScreen(selection("ready", { phase: "loading" }))).toEqual({ kind: "loading" });
  expect(workScreen(selection("error"))).toEqual({
    kind: "notice",
    message: "workSessionFailed",
    retry: true,
  });
  expect(workScreen(selection("unregistered"))).toEqual({
    kind: "notice",
    message: "workSessionUnregistered",
    retry: false,
  });
  expect(workScreen(selection("fresh"))).toEqual({
    kind: "notice",
    message: "startWithMessage",
    retry: false,
  });
  for (const [phase, message] of [
    ["denied", "historyAccessEnded"],
    ["delisted", "workSessionDelisted"],
    ["upgrade", "incompatibleVersions"],
    ["disconnected", "historyOffline"],
  ] as const)
    expect(workScreen(selection(phase))).toEqual({ kind: "notice", message, retry: false });
  // Empty, unpublished and failed-page states are drawn by the turn list itself.
  for (const phase of ["ready", "empty", "unpublished", "failed"])
    expect(workScreen(selection("ready", { phase }))).toEqual({ kind: "turns" });
});
