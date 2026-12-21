import { afterEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../../test-utils/renderHook";
import { fixture, type Frame } from "../../../../../scripts/session-items-fixture";
import { SessionMessages } from "../SessionMessages";

// Migrated from `renderer/types.turn-diff.test.ts`. Mapping and the rows
// that differ: docs/todo/session-v2-step6-test-migration/types.turn-diff.test.md.

const finalDiff = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -398,5 +398,5 @@",
  " context398",
  " context399",
  "-A",
  "+C",
  " context401",
  " context402",
  "",
].join("\n");

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
});
const props = (n: any) => n[Object.keys(n).find((k) => k.startsWith("__reactProps$"))!] ?? {};
const tree = (n: any): any[] => [n, ...Array.from(n.childNodes ?? []).flatMap(tree)];
const textOf = (n: any): string =>
  n.childNodes?.length
    ? Array.from(n.childNodes).map(textOf).join("")
    : (n.nodeValue ?? n.textContent ?? "");

async function mount(frames: Frame[]) {
  ensureMiniDom();
  const f = await fixture(frames);
  const el = document.createElement("div"),
    root = createRoot(el);
  const review: any[] = [];
  cleanup.push(() => {
    act(() => root.unmount());
    f.client.dispose();
  });
  await act(async () => {
    root.render(
      <SessionMessages client={f.client} actions={{ onReview: (args) => review.push(args) }} />,
    );
    await f.client.open("s");
  });
  const find = (key: string, value?: string, under: any = el) =>
    tree(under).filter((n) =>
      value === undefined ? props(n)[key] !== undefined : props(n)[key] === value,
    );
  const click = async (node: any) =>
    act(async () => props(node).onClick({ currentTarget: node, stopPropagation() {} }));
  /** Expand every turn process and every collapsed disclosure, repeatedly. */
  async function expandAll() {
    for (let round = 0; round < 6; round++) {
      const closed = tree(el).filter(
        (n) =>
          (props(n)["data-process"] !== undefined || props(n)["data-disclosure"] !== undefined) &&
          props(n)["aria-expanded"] === false,
      );
      if (!closed.length) return;
      for (const node of closed) await click(node);
    }
  }
  const turn = (id: string) => find("data-turn-id", id)[0];
  const items = () => f.client.current!.state.visibleItems as any[];
  return {
    ...f,
    el,
    review,
    find,
    click,
    expandAll,
    turn,
    items,
    text: (n: any = el) => textOf(n),
  };
}

const start = (turnId = "turn-1"): Frame[] => [
  {
    type: "session_user_message",
    sessionId: "s",
    text: turnId,
    runId: turnId,
    clientMessageId: "client:" + turnId,
  },
  {
    type: "session_started",
    sessionId: "s",
    promptTokens: 0,
    runId: turnId,
    clientMessageId: "client:" + turnId,
  },
];
const snapshot = (overrides: object = {}): Frame => ({
  type: "turn_diff",
  runId: "turn-1",
  turnId: "turn-1",
  cwd: "/repo",
  trackedPaths: ["/repo/src/a.ts"],
  toolCallIds: ["edit-1", "edit-2"],
  complete: true,
  omissions: [],
  files: [{ path: "/repo/src/a.ts", status: "modified", added: 1, removed: 1, diff: finalDiff }],
  ...overrides,
});
const complete: Frame = { type: "turn_complete", reason: "completed", runId: "turn-1" };
const driveComplete = (cwd = "/repo", changedFiles = ["src/a.ts"]): Frame => ({
  type: "background_agent_completed",
  runId: "turn-1",
  agentId: `drive:${cwd}`,
  description: "DriveAgent(codex): edit a file",
  status: "completed",
  workKind: "cc",
  finalText: "done",
  cwd,
  changedFiles,
  originClientMessageId: "client:turn-1",
  enqueuedAt: 1,
});

const workCards = (m: Awaited<ReturnType<typeof mount>>, under?: any) =>
  m
    .find("data-item-type", "fileChange", under)
    .filter((n) =>
      m.items().some((i) => i.itemId === props(n)["data-item-id"] && i.scope === "work"),
    );

describe("execution snapshots and DriveAgent completions", () => {
  test("late original-turn attribution leaves the newer turn and streaming pointers intact", async () => {
    const turn2 = snapshot({
      runId: "turn-2",
      turnId: "turn-2",
      trackedPaths: ["/repo/b.ts"],
      files: [{ path: "/repo/b.ts", status: "added", added: 1, removed: 0, diff: "new diff" }],
    });
    const frames: Frame[] = [
      ...start(),
      snapshot({ files: [], capturedAt: 10 }),
      complete,
      ...start("turn-2"),
      turn2,
      { type: "text_delta", text: "still streaming", runId: "turn-2" },
    ];
    const before = await mount(frames);
    const beforeSecond = before.text(before.turn("turn-2"));
    const m = await mount([...frames, { ...driveComplete(), runId: "turn-2" }]);
    // The completion lands on the turn that launched it, above the newer turn.
    expect(workCards(m, m.turn("turn-1"))).toHaveLength(1);
    expect(m.text(m.turn("turn-1"))).toContain("src/a.ts");
    expect(workCards(m, m.turn("turn-2"))).toHaveLength(0);
    expect(m.text(m.turn("turn-2"))).toBe(beforeSecond);
    expect(m.find("data-message-state", "streaming")).toHaveLength(1);
    expect(m.find("data-turn-id").map((n) => props(n)["data-turn-status"])).toEqual([
      "completed",
      "inProgress",
    ]);
    // A later net-zero capture of the first turn does not drop the external evidence.
    const update = await mount([
      ...frames,
      { ...driveComplete(), runId: "turn-2" },
      snapshot({ runId: "turn-2", files: [], capturedAt: 10_000 }),
    ]);
    expect(workCards(update, update.turn("turn-1"))).toHaveLength(1);
    expect(update.find("data-file", "/repo/b.ts")).toHaveLength(1);
    expect(update.text(update.turn("turn-2"))).toBe(beforeSecond);
  });

  test("external late-change notice preserves the capture omission notice and reason", async () => {
    const m = await mount([
      ...start(),
      snapshot({
        files: [],
        complete: false,
        omissions: [{ path: "/repo/src/a.ts", reason: "capture unavailable" }],
      }),
      driveComplete(),
    ]);
    await m.expandAll();
    expect(m.find("data-omission", "/repo/src/a.ts")).toHaveLength(1);
    expect(m.text()).toContain("capture unavailable");
    expect(m.text()).toContain("覆盖不完整");
    expect(workCards(m)).toHaveLength(1);
    expect(m.find("data-review-path", "/repo/src/a.ts")).toHaveLength(0);
  });

  test("the same relative name in a different external root does not invalidate tracked bytes", async () => {
    const m = await mount([...start(), snapshot(), driveComplete("/other-worktree")]);
    await m.expandAll();
    const turnCard = m.items().find((i) => i.type === "fileChange" && i.scope === "turn");
    expect(turnCard.files.map((f: any) => f.diff.text)).toEqual([finalDiff]);
    expect(m.text()).toContain("-A+C");
    expect(m.text()).not.toContain("+B");
    expect(workCards(m)).toHaveLength(1);
    await m.click(m.find("data-review-path", "/repo/src/a.ts")[0]);
    expect(m.review).toMatchObject([{ path: "/repo/src/a.ts", item: { scope: "turn" } }]);
    expect(m.review[0].item.files[0].diff.text).toBe(finalDiff);
  });
});
