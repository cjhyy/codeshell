import { expect, test } from "bun:test";
import { ActivityFeed, taskPage, TasksUnavailable, verifiedSession } from "../src/activity-feed";
import { HostAccessLost, WorkbenchCapabilityMissing } from "../src/display-state";
import { ReminderOpens, reminderDecision } from "../src/reminder-open";

const row = {
  id: "t_" + "s".repeat(22),
  sessionId: "same",
  kind: "job",
  sessionTitle: "Atlas",
  ordinal: 1,
  updatedAt: 100,
  createdAt: 20,
  status: "waiting",
  group: "waiting",
};
const raw = { schemaVersion: 1, tasks: [row], refreshedAt: 112, partial: true, truncated: true };
const page = taskPage(raw);

test("accept only the typed device snapshot, including source timestamp and coverage", () => {
  const snapshot = taskPage({
    ...raw,
    tasks: [{ ...row, args: "private", cwd: "fixture", stale: true }],
  });
  expect(snapshot).toMatchObject({ partial: true, truncated: true, refreshedAt: 112 });
  expect(snapshot.tasks[0].stale).toBe(true);
  expect(snapshot.tasks[0]).not.toHaveProperty("args");
  expect(snapshot.tasks[0]).not.toHaveProperty("cwd");
  for (const change of [
    { schemaVersion: 2 },
    { refreshedAt: NaN },
    { partial: 0 },
    { tasks: [row, row] },
    { tasks: null },
  ])
    expect(() => taskPage({ ...raw, ...change })).toThrow();
  for (const bad of [
    { id: "guess" },
    { group: "done" },
    { status: "unknown" },
    { kind: "unknown" },
    { sessionId: "" },
    { stale: "no" },
    { ordinal: 0 },
  ])
    expect(() => taskPage({ ...raw, tasks: [{ ...row, ...bad }] })).toThrow();
});
test("waiting, running and finished groups preserve distinct states", () => {
  for (const [status, group] of Object.entries({
    waiting: "waiting",
    paused: "waiting",
    queued: "running",
    running: "running",
    failed: "failed",
    interrupted: "interrupted",
    done: "done",
    cancelled: "done",
  }))
    expect(taskPage({ ...raw, tasks: [{ ...row, status, group }] }).tasks[0].status).toBe(status);
});
test("session jump requires fresh task + same owner + a unique visible session", () => {
  const visible = [{ id: "same" }];
  const task = page.tasks[0];
  expect(verifiedSession(task, page, visible)).toBe("same");
  for (const change of [{ sessionId: "other" }, { id: "t_" + "a".repeat(22) }, { stale: true }])
    expect(
      verifiedSession(task, taskPage({ ...raw, tasks: [{ ...row, ...change }] }), visible),
    ).toBeUndefined();
  for (const list of [[], [{ id: "other", title: "Atlas" }], visible.concat(visible)])
    expect(verifiedSession(task, page, list)).toBeUndefined();
  expect(verifiedSession({ ...task, stale: true }, page, visible)).toBeUndefined();
  expect(verifiedSession(task, undefined, visible)).toBeUndefined();
});
test("a slow refresh coalesces and keeps the last page until the authoritative empty reply", async () => {
  let reads = 0;
  let resume!: () => void;
  const empty = taskPage({ ...raw, tasks: [], truncated: false, partial: false });
  const feed = new ActivityFeed(async () => {
    if (!reads++) return page;
    await new Promise<void>((resolve) => {
      resume = resolve;
    });
    return empty;
  });
  await feed.refresh();
  await feed.refresh(false);
  expect(reads).toBe(1);
  const held = feed.refresh();
  expect(feed.refresh()).toBe(held);
  expect(feed.snapshot()).toEqual({ value: page, busy: true });
  resume();
  await held;
  expect(reads).toBe(2);
  expect(feed.snapshot()).toEqual({ value: empty });
});
test("an aborted read cannot reappear or satisfy a late jump, even with identical session ids", async () => {
  let resume!: () => void;
  const feed = new ActivityFeed(async () => {
    await new Promise<void>((resolve) => {
      resume = resolve;
    });
    return page;
  });
  const old = feed.refresh();
  const late = resume;
  feed.clear();
  const next = feed.refresh();
  late();
  expect(await old).toBeUndefined();
  expect(feed.snapshot()).toEqual({ busy: true });
  feed.clear(true);
  resume();
  expect(await next).toBeUndefined();
  expect(feed.snapshot()).toEqual({ error: "denied" });
});
test("permission loss, old hosts and the inbox switch clear rows. Transient failure stays read only", async () => {
  for (const [error, state] of [
    [new HostAccessLost(), "denied"],
    [new WorkbenchCapabilityMissing(), "missing"],
    [new TasksUnavailable(), "unavailable"],
    [new Error(), "failed"],
  ] as const) {
    let attempts = 0;
    const feed = new ActivityFeed(async () => {
      if (attempts++ === 1) throw error;
      return page;
    });
    await feed.refresh();
    expect(await feed.refresh()).toBeUndefined();
    expect(feed.snapshot().error).toBe(state);
    expect(feed.snapshot().value).toBe(state === "failed" ? page : undefined);
    await feed.refresh(false);
    expect(attempts).toBe(2);
    await feed.refresh();
    expect(feed.snapshot()).toEqual({ value: page });
  }
});
const now = 1800000000000;
const connected = { now, owner: "A", enabled: true, online: true, active: true, lost: false };
test("a cold reminder waits for foreground and authenticated ownership, then asks instead of routing", () => {
  const event = new ReminderOpens().accept("event", now / 1000, now)!;
  expect(reminderDecision(event, { ...connected, owner: undefined, online: false })).toBe("wait");
  expect(reminderDecision(event, { ...connected, active: false })).toBe("wait");
  expect(reminderDecision(event, connected)).toBe("confirm");
  expect(reminderDecision(event, { ...connected, now: now + 300001 })).toBe("discard");
});
test("same-host reconnect requires confirmation. Another computer, lost access and disabled push discard", () => {
  const event = new ReminderOpens().accept("event", now, now, "A")!;
  expect(reminderDecision(event, { ...connected, enabled: undefined, online: false })).toBe("wait");
  expect(reminderDecision(event, connected)).toBe("confirm");
  for (const change of [{ owner: "B" }, { enabled: false }, { enabled: undefined }, { lost: true }])
    expect(reminderDecision(event, { ...connected, ...change })).toBe("discard");
});
test("merges duplicate response + cold read and rejects old, future or unidentifiable reminders", () => {
  const opens = new ReminderOpens();
  expect(opens.accept("e", now, now)).toBeDefined();
  expect(opens.accept("e", now, now, "B")).toBeUndefined();
  for (const date of [0, now - 86400000, now + 70000, NaN])
    expect(opens.accept("x", date, now)).toBeUndefined();
  expect(opens.accept("", now, now)).toBeUndefined();
});
