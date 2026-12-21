/** Independent, named transition checks in addition to the full replay matrix. */
import { expect } from "bun:test";
import { join } from "node:path";
import { allItems, foldLive, type ReplayView } from "./replay-cases.js";
import { ReplayIndex } from "./replay-index.js";
import type { Scenario } from "./scenario-source.js";

function transition({ sample, trigger: { after } }: Scenario) {
  const at = (k: number) => foldLive(sample, k).view;
  const live = foldLive(sample);
  const before = at(after);
  const next = at(after + 1);
  const last = live.view;
  return {
    at,
    before,
    next,
    last,
    steps: live.steps,
    prior: before.turns[0]!,
    changed: next.turns[0]!,
    final: last.turns[0]!,
  };
}

function question(entry: Scenario, answered: boolean) {
  const { prior, changed, final, last } = transition(entry);
  const waiting = {
    type: "question",
    itemId: "id5",
    status: "waiting",
    asynchronous: true,
    requestId: "request",
  };
  expect(prior.status).toBe("completed");
  expect(prior.summary).toContainEqual(expect.objectContaining(waiting));
  expect(changed.summary.map((i) => i.itemId)).not.toContain("id5");
  const card = final.items.find((i) => i.type === "question")!;
  expect(card).toMatchObject({
    ...waiting,
    status: "completed",
    updatedOrdinal: 14,
    outcome: answered ? "answered" : "sessionClosed",
  });
  if (answered) {
    expect(last.turns).toHaveLength(2);
    expect(last.turns[1]!.items[0]).toMatchObject({
      type: "userMessage",
      answers: "id5",
      clientMessageId: "ask-user-request",
      text: { text: "Input" },
    });
    expect(card).toMatchObject({ answeredBy: "ask-user-request", answer: { text: "Option B" } });
  } else {
    expect(last.turns).toHaveLength(1);
    expect(card.answer).toBeUndefined();
    expect(card.answeredBy).toBeUndefined();
    expect(final.items.filter((i) => i.type === "userMessage")).toHaveLength(1);
  }
}

function takeover(entry: Scenario, expectedId: string) {
  const {
    sample,
    trigger: { after },
  } = entry;
  const { prior, at, final, steps } = transition(entry);
  const replay = sample.frames.slice(after, -1);
  const tracked = sample.frames.slice(after - replay.length, after);
  expect(replay.length).toBeGreaterThan(1);
  expect(replay.map((f) => f.source)).toEqual(tracked.map((f) => f.source));
  expect(replay.some((f) => f.event.type === "assistant_message")).toBe(true);
  for (const [n, { event }] of replay.entries()) {
    const first = tracked[n]!.event;
    expect(first.itemSource?.channel).toBe("fileTracker");
    expect(event.itemSource).toEqual({ ...first.itemSource, channel: "roomAgent" });
    expect(event).toEqual({ ...first, itemSource: event.itemSource });
  }
  const replies = prior.items.filter((i) => i.type === "agentMessage");
  expect(replies).toHaveLength(1);
  expect(replies[0]).toMatchObject({
    itemId: expectedId,
    source: { channel: "fileTracker" },
    text: { text: "x" },
  });
  expect(steps.slice(after, -1).flat()).toEqual([]);
  expect(at(sample.frames.length - 1).turns[0]!.items).toEqual(prior.items);
  expect(final.items.filter((i) => i.type === "agentMessage")).toHaveLength(1);
  expect(final.items.at(-1)).toMatchObject({
    itemId: expectedId,
    ordinal: replies[0]!.ordinal,
    final: true,
    text: { text: "x" },
  });
  expect(final.finalAgentItemId).toBe(expectedId);
  if (expectedId === "message-uuid:block:2")
    expect(final.items.filter((i) => i.itemId === "id5")).toHaveLength(1);
}

export const recordedChecks = {
  native(entry: Scenario) {
    const { prior, changed, final } = transition(entry);
    expect(prior.items[0]).toMatchObject({ source: { channel: "native" }, status: "inProgress" });
    expect(changed.items[0]).toMatchObject({ status: "completed", ordinal: 3 });
    expect(final.summary).toHaveLength(1);
    expect(final.summary[0]).toMatchObject({
      itemId: "id2:agentMessage:0",
      text: { text: "x" },
      final: true,
    });
  },
  codex(entry: Scenario) {
    const { prior, final } = transition(entry);
    expect(prior.status).toBe("inProgress");
    expect(final).toMatchObject({ trigger: "backgroundWake", status: "completed" });
    expect(final.firstUserItemId).toBeUndefined();
    expect(final.summary.map((i) => i.itemId)).toEqual([prior.items[0]!.itemId]);
  },
  "claude-code"(entry: Scenario) {
    const { before, next, final } = transition(entry);
    expect(next).toEqual(before);
    expect(final.items).toHaveLength(2);
    expect(final.items[1]).toMatchObject({
      type: "agentMessage",
      text: { text: "xxx" },
      ordinal: 5,
    });
  },
  agent(entry: Scenario) {
    const { prior, final } = transition(entry);
    expect(prior.items.at(-1)).toMatchObject({
      agentId: "id10",
      status: "inProgress",
      childCount: 0,
    });
    const children = final.children.id10!;
    expect(children.length).toBeGreaterThan(1);
    expect(final.items.find((i) => i.itemId === "id10")).toMatchObject({
      type: "subAgent",
      agentKind: "native",
      status: "completed",
      result: { text: "Result" },
      childCount: children.length,
    });
    expect(final.stats.subAgents).toBe(1);
  },
  question(entry: Scenario) {
    const { prior, changed, final } = transition(entry);
    expect(prior.items.at(-1)).toMatchObject({
      type: "question",
      itemId: "id5",
      status: "inProgress",
      args: { value: { question: "Example?" } },
    });
    expect(changed.items.at(-1)).toMatchObject({ status: "completed", updatedOrdinal: 6 });
    expect(final.summary.map((i) => i.type)).toEqual(["userMessage", "agentMessage"]);
  },
  compact(entry: Scenario) {
    const { prior, changed, final } = transition(entry);
    expect(prior.items).toHaveLength(1);
    expect(changed.items.at(-1)).toMatchObject({
      type: "contextCompaction",
      boundary: "compact",
      strategy: "micro",
      ordinal: 3,
    });
    expect(final.stats.byType.contextCompaction).toBe(1);
    expect(final.items[1]).toEqual(changed.items[1]!);
  },
  retry(entry: Scenario) {
    const { prior, changed, final, last, steps } = transition(entry);
    const failed = prior.items.at(-1)!;
    expect(failed).toMatchObject({
      type: "agentMessage",
      status: "inProgress",
      text: { text: "xxxx" },
    });
    expect(steps[39]).toContainEqual(
      expect.objectContaining({ op: "removeItems", itemIds: [failed.itemId] }),
    );
    expect(changed.items).toEqual(prior.items.slice(0, -1));
    expect(last.removed).toEqual([{ turnId: "id2", itemId: failed.itemId, removedOrdinal: 40 }]);
    expect(final.summary.at(-1)).toMatchObject({ ordinal: 42, final: true, text: { text: "x" } });
    expect(final.finalAgentItemId).not.toBe(failed.itemId);
    expect(entry.sample.frames[40]!.event).toMatchObject({
      type: "stream_request_start",
      messageId: "id18",
    });
  },
  parallel(entry: Scenario) {
    const { prior, changed, final } = transition(entry);
    expect(prior.items.slice(-2).map((i) => [i.itemId, i.status])).toEqual([
      ["id4", "inProgress"],
      ["id5", "inProgress"],
    ]);
    expect(changed.items.slice(-2).map((i) => i.status)).toEqual(["inProgress", "completed"]);
    expect(final.items.slice(2, 4).map((i) => [i.itemId, i.updatedOrdinal])).toEqual([
      ["id4", 10],
      ["id5", 8],
    ]);
  },
  "agent-cross-turn"(entry: Scenario) {
    const { before, prior, changed, last, final } = transition(entry);
    expect(prior.status).toBe("completed");
    expect(before.turns[1]!.status).toBe("inProgress");
    expect(prior.stats.backgroundRunning).toBe(1);
    expect(prior.children.id4![0]).toMatchObject({ itemId: "id4:id6", status: "inProgress" });
    expect(changed.children.id4![0]).toMatchObject({
      turnId: "id2",
      status: "completed",
      updatedOrdinal: 11,
    });
    expect(last.turns[1]!.children).toEqual({});
    expect(final.stats.backgroundRunning).toBe(0);
    expect(final.items.find((i) => i.itemId === "id4")).toMatchObject({
      status: "completed",
      result: { text: "Result" },
    });
  },
  "async-answer": (entry: Scenario) => question(entry, true),
  "async-close": (entry: Scenario) => question(entry, false),
  "takeover-codex": (entry: Scenario) => takeover(entry, "codex-item"),
  "takeover-claude": (entry: Scenario) => takeover(entry, "message-uuid:block:2"),
};

function completion(entry: Scenario, kind: "cc" | "shell", status: "completed" | "failed") {
  const {
    sample,
    trigger: { after },
  } = entry;
  const t = transition(entry);
  const receipt = sample.frames[after]!.event;
  const registration = sample.frames.find((f) => f.event.type === "background_work_started")!;
  const launch = registration.event;
  if (receipt.type !== "background_agent_completed" || launch.type !== "background_work_started")
    throw new Error("Completion is not at the declared trigger");
  expect(receipt.agentId).toBe(launch.workId);
  expect(receipt.workKind).toBe(kind);
  const bound = (view: ReplayView) =>
    allItems(view).filter((i) => "toolCallId" in i && i.toolCallId === launch.toolCallId);
  const id = kind === "cc" ? launch.workId : launch.toolCallId;
  expect(bound(t.before)).toHaveLength(1);
  const active = bound(t.before)[0]!;
  expect(active).toMatchObject({
    turnId: "id2",
    itemId: id,
    status: "inProgress",
    workId: launch.workId,
    ...(kind === "cc"
      ? { type: "subAgent", agentKind: "externalCli", cli: launch.cli }
      : { type: "commandExecution" }),
  });
  expect(t.prior.stats.backgroundRunning).toBe(launch.background ? 1 : 0);
  if (launch.background) expect(active).toMatchObject({ background: true });
  else expect(active).not.toHaveProperty("background");
  expect(t.steps[after]!.filter((op) => op.op === "patchItem").map((op) => op.itemId)).toEqual([
    id,
  ]);
  // A file summary may be added, but a second completion card must never appear.
  const inserted = t.steps[after]!.filter((op) => op.op === "upsertItem").map((op) => op.item.type);
  expect(inserted).toEqual(receipt.changedFiles?.length ? ["fileChange"] : []);
  expect(allItems(t.next).filter((i) => i.itemId !== id && i.type !== "fileChange")).toEqual(
    allItems(t.before).filter((i) => i.itemId !== id && i.type !== "fileChange"),
  );
  for (const view of [t.next, t.last]) {
    expect(bound(view)).toHaveLength(1);
    expect(bound(view)[0]).toMatchObject({
      itemId: id,
      ordinal: active.ordinal,
      turnId: "id2",
      status,
      updatedOrdinal: after + 1,
    });
    expect(view.turns[0]!.stats.backgroundRunning).toBe(0);
    expect(view.turns[0]!.stats.subAgents).toBe(kind === "cc" ? 1 : 0);
    expect(allItems(view).filter((i) => i.itemId === id)).toHaveLength(1);
  }
  return { ...t, done: bound(t.last)[0]! };
}

export const workChecks = {
  "drive-next-turn"(entry: Scenario) {
    const { prior, before, next, done, final } = completion(entry, "cc", "completed");
    expect(prior.status).toBe("completed");
    expect(before.turns[1]!.status).toBe("inProgress");
    expect(next.turns[1]).toEqual(before.turns[1]!);
    expect(done).toMatchObject({
      result: { text: "Result" },
      externalSessionId: "id11",
      originClientMessageId: "id3",
    });
    expect(final.items.filter((i) => i.type === "toolCall").map((i) => i.toolName)).toEqual([
      "DriveAgentJobs",
    ]);
    expect(final.stats.operations).toBe(1);
  },
  "drive-worktree"(entry: Scenario) {
    const { prior, final, done } = completion(entry, "cc", "completed");
    expect(prior.items.find((i) => i.itemId === "id17")).toMatchObject({
      externalSessionId: "id18",
      isolation: "worktree",
    });
    const worktree = {
      path: "sample/tree",
      branch: "example-branch",
      disposition: "discarded",
    } as const;
    expect(done).toMatchObject({ worktree, changedFileCount: 2 });
    expect(final.stats.changedFiles).toBeUndefined();
    expect(final.stats.workChanges).toEqual([
      { workId: "id17", isolated: true, files: 2, worktree },
    ]);
    const files = final.items.find((i) => i.type === "fileChange")!;
    expect(files).toMatchObject({ scope: "work", worktree });
    expect(files.files).toEqual([{ path: "sample/id19.ts" }, { path: "sample/id20.ts" }]);
  },
  "drive-foreground"(entry: Scenario) {
    const { prior, done, final } = completion(entry, "cc", "completed");
    expect(prior.status).toBe("inProgress");
    expect(done).toMatchObject({ result: { text: "Result" }, cli: "claude" });
    expect(final.status).toBe("completed");
    expect(final.stats.operations).toBe(0);
  },
  "drive-cancel"(entry: Scenario) {
    const { prior, done, final } = completion(entry, "cc", "failed");
    expect(prior.items.at(-1)).toMatchObject({
      toolName: "DriveAgentJobs",
      args: { value: { action: "cancel" } },
      status: "inProgress",
    });
    expect(done).toMatchObject({ cancelled: true, error: { text: "Error" } });
    expect(final.items.at(-1)).toMatchObject({ itemId: "id13", status: "completed" });
  },
  "drive-restart"(entry: Scenario, dir: string) {
    const {
      sample: { sessionId, frames },
      trigger: { after },
    } = entry;
    const path = join(dir, "restart.sqlite");
    const running = ReplayIndex.open(path);
    try {
      running.project(sessionId, frames.slice(0, after));
    } finally {
      running.close();
    }
    const host = ReplayIndex.open(path);
    try {
      // The test supplies the two restart observations. A recognized survivor
      // in either one would keep running, without an interruption event.
      const orphan = (registered: string[], history: string[]) =>
        Object.entries(host.foldState(sessionId).works)
          .filter(([id, w]) => !w.done && !registered.includes(id) && !history.includes(id))
          .map(([id]) => id);
      expect(orphan(["lost-work"], [])).toEqual([]);
      expect(orphan([], ["lost-work"])).toEqual([]);
      const missing = orphan([], []);
      expect(missing).toEqual(["lost-work"]);
      const receipt = frames[after]!;
      expect(receipt).toMatchObject({
        origin: "supplement",
        event: { type: "background_agent_completed", agentId: missing[0] },
      });
      host.project(sessionId, [receipt]);
      expect(orphan([], [])).toEqual([]);
      const { done, last } = completion(entry, "cc", "failed");
      expect(done).toMatchObject({ error: { text: "Interrupted by Host restart" } });
      expect(host.view(sessionId)).toEqual(last);
    } finally {
      host.close();
    }
  },
  "shell-exit"(entry: Scenario) {
    const { prior, done, final } = completion(entry, "shell", "failed");
    expect(prior.status).toBe("completed");
    expect(done).toMatchObject({
      command: { text: "echo sample" },
      background: true,
      exitCode: 7,
      error: { text: "Error" },
    });
    expect(final.status).toBe("completed");
    expect(final.stats.operations).toBe(1);
  },
};
